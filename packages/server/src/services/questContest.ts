import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { playerEntities } from '../db/schema.ts';
import type { Executor } from '../db/tx.ts';
import { listQuestContestRankingSeasons } from '../master/index.ts';
import { score64, scoreValue, type LiveInteger } from '../live/score64.ts';
import { rejectRequest } from './errors.ts';
import { decodeJsonSingletonBlob, getSingleton, putSingleton } from './playerState.ts';
import { DISPLAY_COUNT, playerDivision, rankingPlayers, rankingSource } from './rankingPlayers.ts';

const REPLAY_COUNT = 100;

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

export async function contestPlacements(
  playerId: string, previous: Decoded, cleared: boolean, score: LiveInteger, now: number, tx: Executor,
) {
  const seasons = await listQuestContestRankingSeasons();
  const season = seasons.filter(s => s.Id && s.StartTime != null && s.StartTime <= now)
    .sort((a, b) => Number(b.StartTime) - Number(a.StartTime))[0];
  if (!season) throw new Error('Quest:Start: no active contest season');
  const division = await playerDivision(playerId, 'Quest:Start', tx);
  const source = rankingSource(division, 'Quests', previous.QuestId);
  const best = score64(previous.HighestScore);
  const start = Number(season.StartTime);
  const changedSeason = previous.CurrentRankingSeasonID !== season.Id;
  if (changedSeason) {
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
  }
  const oldSeason = score64(previous.CurrentRankingHighestScore);
  const oldSeasonTime = previous.CurrentRankingHighestScoreTime ?? 0;
  const value = cleared ? score64(score) : 0n;
  if (value > score64(previous.CurrentRankingHighestScore)) {
    previous.CurrentRankingHighestScore = score;
    previous.CurrentRankingHighestScoreTime = now;
  }
  const current = score64(previous.CurrentRankingHighestScore);
  // Compare both lifetime and seasonal records in one snapshot. Acquire the
  // lock in a separate statement so a waiting transaction sees the new score.
  const lock = JSON.stringify(['contest', division, previous.QuestId]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
  const position = (field: 'score' | 'season_score', points: bigint, at: number) => {
    if (!points) return sql`0`;
    const column = sql.identifier(field);
    const time = sql.identifier(field === 'score' ? 'achieved' : 'season_time');
    return sql`1 + (count(*) filter (where ${column} > ${String(points)}::bigint
      or (${column} = ${String(points)}::bigint and (${time}, id collate "C") < (${at}::bigint, ${playerId}))))::int`;
  };
  const before = position('score', best, previous.HighestScoreTime ?? 0);
  const after = value > best ? position('score', value, now) : before;
  const [ranks] = await tx.execute<{ prior: number; next: number; old_season: number; season: number }>(sql`
    select ${before} as prior, ${after} as next,
           ${position('season_score', oldSeason, oldSeasonTime)} as old_season,
           ${position('season_score', current, previous.CurrentRankingHighestScoreTime ?? 0)} as season
    from (
      -- Pre-season saves have no season ID. Apply the same timestamp
      -- checks to peers that we applied to the player above.
      select id, score, achieved,
             case when use_best then achieved else recorded_time end as season_time,
             case when use_best then score else recorded end as season_score
      from (
        select *, legacy and achieved >= ${start} and score > recorded as use_best
        from (
          select id, score, achieved, stats->>'season' = '' as legacy,
                 (stats->>'seasonTime')::bigint as recorded_time,
                 case when stats->>'season' = ${season.Id}
                   or (stats->>'season' = '' and (stats->>'seasonTime')::bigint >= ${start})
                   then (stats->>'seasonScore')::bigint else 0 end as recorded
          from (${source}) scores where id <> ${playerId}
        ) eligible
      ) records
    ) peers
    group by ()
  `);
  if (changedSeason) previous.CurrentRankingHighestRank = ranks.old_season;
  if (cleared && (!previous.CurrentRankingHighestRank || ranks.season < previous.CurrentRankingHighestRank)) {
    previous.CurrentRankingHighestRank = ranks.season;
  }
  return { before: ranks.prior, after: ranks.next, seasonRank: ranks.season };
}

// The public board and its replay track the lifetime best across seasons.
async function leaderboard(playerId: string, questId: string, tx: Executor) {
  const rows = await rankingPlayers(playerId, 'Quest', tx, 'Quests', questId);
  return rows.map(({ player, user, userId, score, rank }) => ({
    id: player.id, userId, score, rank, name: user.Name ?? player.name, emblemId: user.EmblemId,
  }));
}

export async function contestRanking(playerId: string, questId: string, tx: Executor) {
  const board = await leaderboard(playerId, questId, tx);
  const self = board.find(row => row.id === playerId);
  const page = board.slice(0, DISPLAY_COUNT);
  const decks = await tx.select({ owner: playerEntities.playerId, blob: playerEntities.blob })
    .from(playerEntities).where(and(eq(playerEntities.kind, deckKey(questId)),
      inArray(playerEntities.playerId, page.map(row => row.id))));
  const byOwner = new Map(decks.map(row => [row.owner, decodeJsonSingletonBlob(row.blob)]));
  return {
    SelfHighestRank: self?.rank ?? 0,
    SelfScore: scoreValue(self?.score),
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
  rejectRequest('Quest:GetRankingLiveResult: live result is not available');
}

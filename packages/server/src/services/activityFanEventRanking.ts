import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { db } from '../db/client.ts';
import type { Executor } from '../db/tx.ts';
import { score64, scoreValue } from '../live/score64.ts';
import { accountOf, commonResponse, playerForAccount } from './activity.ts';
import { FAN_EVENT_RANKINGS, isFanEventId } from './activityCatalog.ts';
import { ERROR_CODE, rejectRequest } from './errors.ts';
import { register } from './handlers.ts';
import { decodeJsonSingletonBlob, getSingleton, putSingleton } from './playerState.ts';
import { DISPLAY_COUNT, rankingPlayers } from './rankingPlayers.ts';
import { refreshSnapshot } from './salary.ts';


/** Solis updateFanEventRanking. Only accept settled server progress inside the player's transaction. */
export async function recordFanEventBest(playerId: string, progress: Decoded, now: number, tx: Executor) {
  const id = String(progress.ActivityFanEventId ?? '');
  if (!isFanEventId(id)) throw new Error('Activity:FinishFanEvent: unknown event');
  const characters: Decoded[] = progress.Characters ?? [];
  const ids = characters.map(c => c.CharacterId);
  if (ids.length !== 3 || ids.some(id => !id) || new Set(ids).size !== ids.length) {
    throw new Error('Activity:FinishFanEvent: invalid lineup');
  }
  const score = characters.reduce((total, c) => total + score64(c.ActivityPoint), 0n);
  const rankings = await getSingleton(playerId, FAN_EVENT_RANKINGS, tx) ?? {};
  if (score <= score64(rankings[id]?.BestScore)) return false;
  rankings[id] = { BestScore: scoreValue(score), BestScoreTime: now, CharacterIds: ids };
  await putSingleton(playerId, FAN_EVENT_RANKINGS, rankings, tx);
  await refreshSnapshot(playerId, now, tx);
  return true;
}

register('Activity:GetFanEventRanking', async ctx => {
  const self = await playerForAccount(accountOf(ctx), ctx.name);
  const id = String(ctx.request?.ActivityFanEventId ?? '');
  if (!isFanEventId(id)) rejectRequest('Activity:GetFanEventRanking: unknown event', ERROR_CODE.INVALID_ARGUMENT);
  const board = await rankingPlayers(self.id, ctx.name, db, FAN_EVENT_RANKINGS, id);
  const own = board.find(row => row.player.id === self.id);
  return {
    __msg: ctx.responseShape,
    SelfRank: own?.rank ?? 0,
    SelfScore: scoreValue(own?.score),
    RankInfos: board.slice(0, DISPLAY_COUNT).map(({ player, userId, user, score, points, rank }) => ({
      __msg: 'Solis.Common.Proto.Api.FanEventRankingInfo',
      Rank: rank, Score: scoreValue(score), UserId: userId, Name: player.name,
      ManagerLevel: player.level, CharacterIds: decodeJsonSingletonBlob(points!)?.[id].CharacterIds, EmblemId: user.EmblemId,
    })),
    CommonResponse: commonResponse({}),
  };
}, { ownsState: true });

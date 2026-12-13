import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { db } from '../db/client.ts';
import type { Executor } from '../db/tx.ts';
import { score64, scoreValue } from '../live/score64.ts';
import { accountOf, commonResponse, playerForAccount } from './activity.ts';
import { FAN_EVENT_RANKINGS, isFanEventId } from './activityCatalog.ts';
import { publicUserIdOf } from './friendLinks.ts';
import { register } from './handlers.ts';
import { decodeJsonSingletonBlob, getSingleton, putSingleton } from './playerState.ts';
import { rankOrder, rankingPlayers } from './rankingPlayers.ts';
import { refreshSnapshot } from './salary.ts';

const DISPLAY_COUNT = 100;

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
  rankings[id] = { BestScore: scoreValue(score), CharacterIds: ids };
  await putSingleton(playerId, FAN_EVENT_RANKINGS, rankings, tx);
  await refreshSnapshot(playerId, now, tx);
  return true;
}

register('Activity:GetFanEventRanking', async ctx => {
  const self = await playerForAccount(accountOf(ctx), ctx.name);
  const id = String(ctx.request?.ActivityFanEventId ?? '');
  if (!isFanEventId(id)) throw new Error('Activity:GetFanEventRanking: unknown event');
  const profiles = await rankingPlayers(self.id, ctx.name, db, FAN_EVENT_RANKINGS);
  const board = profiles.flatMap(({ player, user, points }) => {
    const best = points && decodeJsonSingletonBlob(points)?.[id];
    const score = score64(best?.BestScore);
    return score > 0n ? [{ player, user, score, ids: best.CharacterIds }] : [];
  }).sort(rankOrder);
  const pos = board.findIndex(row => row.player.id === self.id);
  return {
    __msg: ctx.responseShape,
    SelfRank: pos + 1,
    SelfScore: scoreValue(board[pos]?.score),
    RankInfos: board.slice(0, DISPLAY_COUNT).map(({ player, user, score, ids }, i) => ({
      __msg: 'Solis.Common.Proto.Api.FanEventRankingInfo',
      Rank: i + 1, Score: scoreValue(score), UserId: publicUserIdOf(player), Name: player.name,
      ManagerLevel: player.level, CharacterIds: ids, EmblemId: user.EmblemId,
    })),
    CommonResponse: commonResponse({}),
  };
}, { ownsState: true });

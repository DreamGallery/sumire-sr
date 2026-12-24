import { and, eq, or } from 'drizzle-orm';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { playerEntities } from '../db/schema.ts';
import type { Executor } from '../db/tx.ts';
import { decodeJsonSingletonBlob } from './playerState.ts';
import { DISPLAY_COUNT, rankingPlayers } from './rankingPlayers.ts';

export async function towerRanking(
  playerId: string, questIds: string[], latestClearField: (id: string) => string, exec: Executor,
) {
  // Tower floors cannot be replayed after clearing, so LastClearedTime
  // represents the first clear of the player's highest floor.
  const board = await rankingPlayers(playerId, 'Quest:ListTowerRanking', exec, 'Tower', questIds);
  const self = board.find(row => row.player.id === playerId);
  const page = board.slice(0, DISPLAY_COUNT).map(row => ({ ...row, floor: Number(row.score) }));
  const replays = page.length ? await exec
    .select({ owner: playerEntities.playerId, blob: playerEntities.blob })
    .from(playerEntities)
    .where(or(...page.map(({ player, floor }) => and(
      eq(playerEntities.playerId, player.id), eq(playerEntities.kind, latestClearField(questIds[floor - 1])),
    )))) : [];
  const decks = new Map(replays.map(({ owner, blob }) => {
    const result = decodeJsonSingletonBlob(blob)?.Result as Decoded | undefined;
    const infos = result?.UserInfos as Decoded[] | undefined;
    return [owner, infos?.[0]?.UserDeck as Decoded | undefined];
  }));
  return {
    SelfHighestRank: self?.rank ?? 0,
    SelfQuestId: self ? questIds[Number(self.score) - 1] : '',
    TotalQuestNum: questIds.length,
    Ranks: page.map(({ player, user, userId, floor }, i) => ({
      __msg: 'Solis.Common.Proto.Api.QuestTowerRankInfo',
      Rank: i + 1,
      QuestId: questIds[floor - 1],
      UserId: userId,
      UserName: player.name,
      EmblemId: user.EmblemId,
      DeckName: decks.get(player.id)?.DeckName,
      Cards: decks.get(player.id)?.Cards,
    })),
  };
}

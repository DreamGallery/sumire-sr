import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import userShape from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_User.ts';
import questShape from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_UserQuest.ts';
import { decodeMessage, Reader, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { accounts, playerEntities, players } from '../db/schema.ts';
import type { Executor } from '../db/tx.ts';
import { rankingDivisionId } from '../profiles/sandbox/division.ts';
import { publicUserIdOf } from './friendLinks.ts';
import { decodeJsonSingletonBlob } from './playerState.ts';

// QuestRankingDisplayNum in the master Setting, like RaceRankingDisplayNum.
const DISPLAY_COUNT = 100;

export async function towerRanking(
  playerId: string, questIds: string[], latestClearField: (id: string) => string, exec: Executor,
) {
  const floorNumbers = new Map(questIds.map((id, i) => [id, i + 1]));
  const progress = await exec
    .select({ owner: playerEntities.playerId, questId: playerEntities.entityKey, blob: playerEntities.blob })
    .from(playerEntities)
    .where(and(eq(playerEntities.kind, 'Quests'), inArray(playerEntities.entityKey, questIds)));
  const floors = new Map<string, number>();
  for (const { owner, questId, blob } of progress) {
    const quest = decodeMessage(questShape, new Reader(Buffer.from(blob, 'base64')));
    if (Number(quest.LastClearedTime ?? 0) > 0) {
      floors.set(owner, Math.max(floors.get(owner) ?? 0, floorNumbers.get(questId)!));
    }
  }

  const profiles = await exec
    .select({ player: players, blob: playerEntities.blob })
    .from(players)
    .innerJoin(accounts, eq(accounts.id, players.accountId))
    .innerJoin(playerEntities, and(eq(playerEntities.playerId, players.id), eq(playerEntities.kind, 'User')))
    .where(and(inArray(players.id, [...new Set([...floors.keys(), playerId])]),
      isNull(accounts.deletedAt), eq(accounts.isBanned, false)));
  const users = profiles.map(({ player, blob }) => ({
    player, user: decodeMessage(userShape, new Reader(Buffer.from(blob, 'base64'))), floor: floors.get(player.id) ?? 0,
  }));
  const profile = users.find(({ player }) => player.id === playerId);
  if (!profile) throw new Error('Quest:ListTowerRanking: missing user for ranking');
  const division = rankingDivisionId(profile.user);
  const board = users.filter(({ user, floor }) => rankingDivisionId(user) === division && floor > 0)
    .sort((a, b) => b.floor - a.floor || (a.player.id < b.player.id ? -1 : a.player.id > b.player.id ? 1 : 0));
  const self = board.findIndex(({ player }) => player.id === playerId);
  const page = board.slice(0, DISPLAY_COUNT);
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
    SelfHighestRank: self + 1,
    SelfQuestId: self < 0 ? '' : questIds[board[self].floor - 1],
    TotalQuestNum: questIds.length,
    Ranks: page.map(({ player, user, floor }, i) => ({
      __msg: 'Solis.Common.Proto.Api.QuestTowerRankInfo',
      Rank: i + 1,
      QuestId: questIds[floor - 1],
      UserId: publicUserIdOf(player),
      UserName: player.name,
      EmblemId: user.EmblemId,
      DeckName: decks.get(player.id)?.DeckName,
      Cards: decks.get(player.id)?.Cards,
    })),
  };
}

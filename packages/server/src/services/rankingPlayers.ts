import { and, eq, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import userShape from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_User.ts';
import { decodeMessage, Reader } from '@sumire-sr/protocol/runtime/proto.ts';
import { accounts, playerEntities, players } from '../db/schema.ts';
import type { Executor } from '../db/tx.ts';
import { rankingDivisionId } from '../profiles/sandbox/division.ts';

/** One snapshot of players and their selected score record in the caller's division. */
export async function rankingPlayers(
  playerId: string, rpc: string, tx: Executor, kind: string, entityKey?: string,
) {
  const points = alias(playerEntities, 'points');
  const rows = await tx.select({ player: players, profile: playerEntities.blob, points: points.blob })
    .from(players)
    .innerJoin(accounts, eq(accounts.id, players.accountId))
    .innerJoin(playerEntities, and(eq(playerEntities.playerId, players.id), eq(playerEntities.kind, 'User')))
    .leftJoin(points, and(eq(points.playerId, players.id), eq(points.kind, kind),
      entityKey === undefined ? undefined : eq(points.entityKey, entityKey)))
    .where(and(isNull(accounts.deletedAt), eq(accounts.isBanned, false)));
  const profiles = rows.map(row => ({
    ...row, user: decodeMessage(userShape, new Reader(Buffer.from(row.profile, 'base64'))),
  }));
  const self = profiles.find(row => row.player.id === playerId);
  if (!self) throw new Error(`${rpc}: missing user for ranking`);
  const division = rankingDivisionId(self.user) ?? '';
  return profiles.filter(row => (rankingDivisionId(row.user) ?? '') === division);
}

type RankedPlayer = { player: { id: string }; score: bigint };

export function rankOrder(a: RankedPlayer, b: RankedPlayer) {
  if (a.score !== b.score) return a.score > b.score ? -1 : 1;
  return a.player.id < b.player.id ? -1 : a.player.id > b.player.id ? 1 : 0;
}

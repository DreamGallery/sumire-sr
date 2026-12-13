import { rankOrder, rankingPlayers } from './rankingPlayers.ts';
import companyShape from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_UserCompany.ts';
import characterShape from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_UserCharacter.ts';
import { decodeMessage, Reader, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import type { Executor } from '../db/tx.ts';
import { score64, scoreValue } from '../live/score64.ts';
import { isSandbox } from '../profile.ts';
import { sandboxUserCompany } from '../profiles/sandbox/company.ts';
import { publicUserIdOf } from './friendLinks.ts';
import { isFreshPlayer } from './playerState.ts';

const DISPLAY_COUNT = 100;
export const BOND_POINTS = 999999;

/** Apply the same office points as User:Get without changing the stored balance. */
export function companyForResponse(base: Decoded | undefined, fresh: boolean) {
  if (isSandbox()) return sandboxUserCompany(base);
  if (base && !fresh) return { ...base, EnjoyPoint: BOND_POINTS } as Decoded;
  return base;
}

function companyPoints(company: Decoded) {
  return score64(company.EnjoyPoint) + score64(company.TrustPoint) + score64(company.SalaryPoint);
}

async function companyEntries(playerId: string, characterId: string | null, tx: Executor) {
  const profiles = await rankingPlayers(playerId, 'Company', tx,
    characterId === null ? 'Company' : 'Characters', characterId ?? undefined);
  return profiles.filter(row => characterId === null || row.points !== null)
    .map(({ player, user, points }) => {
      const data = points === null ? undefined : decodeMessage(
        characterId === null ? companyShape : characterShape, new Reader(Buffer.from(points, 'base64')),
      );
      const company = characterId === null ? companyForResponse(data, isFreshPlayer(player)) : undefined;
      const score = characterId === null ? companyPoints(company ?? {}) : score64(data?.CompanyEnjoyPoint);
      return { player, user, company, score };
    });
}

export async function companyRank(playerId: string, characterId: string | null, tx: Executor) {
  const entries = await companyEntries(playerId, characterId, tx);
  const self = entries.find(row => row.player.id === playerId);
  if (!self) return 0;
  let rank = 1;
  for (const entry of entries) if (rankOrder(entry, self) < 0) rank++;
  return rank;
}

export async function companyRanking(playerId: string, characterId: string | null, tx: Executor) {
  const board = (await companyEntries(playerId, characterId, tx)).sort(rankOrder);
  const pos = board.findIndex(row => row.player.id === playerId);
  return {
    SelfRank: pos + 1,
    SelfPoint: scoreValue(board[pos]?.score),
    RankingInfos: board.slice(0, DISPLAY_COUNT).map(({ player, user, company, score }, i) => {
      const identity = {
        UserId: publicUserIdOf(player), ManagerName: player.name, EmblemId: user.EmblemId, CurrentRank: i + 1,
      };
      if (characterId !== null) return {
        __msg: 'Solis.Common.Proto.Api.CompanyEnjoyCharacterRankingInfo',
        ...identity, CurrentEnjoyPoint: scoreValue(score),
      };
      return {
        __msg: 'Solis.Common.Proto.Api.CompanyRankingInfo',
        ...identity, CurrentPoint: scoreValue(score), CurrentEnjoyPoint: company?.EnjoyPoint,
        CurrentTrustPoint: company?.TrustPoint, CurrentSalaryPoint: company?.SalaryPoint,
      };
    }),
  };
}

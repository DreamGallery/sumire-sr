import { DISPLAY_COUNT, playerDivision, rankingPlayers, rankingPosition, rankingSource } from './rankingPlayers.ts';
import companyShape from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_UserCompany.ts';
import { decodeMessage, Reader, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import type { Executor } from '../db/tx.ts';
import { scoreValue } from '../live/score64.ts';
import { isSandbox } from '../profile.ts';
import { sandboxUserCompany } from '../profiles/sandbox/company.ts';

export function companyForResponse(base: Decoded | undefined) {
  return isSandbox() ? sandboxUserCompany(base) : base;
}

export async function companyRank(playerId: string, characterId: string | null, tx: Executor) {
  const division = await playerDivision(playerId, 'Company', tx);
  const source = rankingSource(division, characterId === null ? 'Company' : 'Characters', characterId ?? '');
  return rankingPosition(playerId, source, tx);
}

export async function companyRanking(playerId: string, characterId: string | null, tx: Executor) {
  const board = await rankingPlayers(playerId, 'Company', tx,
    characterId === null ? 'Company' : 'Characters', characterId ?? undefined);
  const self = board.find(row => row.player.id === playerId);
  return {
    SelfRank: self?.rank ?? 0,
    SelfPoint: scoreValue(self?.score),
    RankingInfos: board.slice(0, DISPLAY_COUNT).map(({ player, userId, user, points, score, rank }) => {
      const identity = {
        UserId: userId, ManagerName: player.name, EmblemId: user.EmblemId, CurrentRank: rank,
      };
      if (characterId !== null) return {
        __msg: 'Solis.Common.Proto.Api.CompanyEnjoyCharacterRankingInfo',
        ...identity, CurrentEnjoyPoint: scoreValue(score),
      };
      const company = companyForResponse(points === null ? undefined
        : decodeMessage(companyShape, new Reader(Buffer.from(points, 'base64'))));
      return {
        __msg: 'Solis.Common.Proto.Api.CompanyRankingInfo',
        ...identity, CurrentPoint: scoreValue(score), CurrentEnjoyPoint: company?.EnjoyPoint,
        CurrentTrustPoint: company?.TrustPoint, CurrentSalaryPoint: company?.SalaryPoint,
      };
    }),
  };
}

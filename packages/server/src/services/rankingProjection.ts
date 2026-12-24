import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { score64 } from '../live/score64.ts';

export const FAN_EVENT_RANKINGS = 'ActivityFanEventRankings';
export const rankedKinds = ['User', 'Company', 'Characters', 'Quests', FAN_EVENT_RANKINGS];

// Keep the searchable fields on the source row so replacement, deletion and
// rollback cannot leave stale scores. Decimal strings preserve int64 in JSON.
export function rankingProjection(kind: string, value: Decoded): Record<string, string> | null {
  switch (kind) {
    case 'User':
      return { division: value.DivisionId || '' };
    case 'Company':
      return { score: String(score64(value.EnjoyPoint) + score64(value.TrustPoint) + score64(value.SalaryPoint)) };
    case 'Characters':
      return { score: String(score64(value.CompanyEnjoyPoint)) };
    case 'Quests':
      return {
        score: String(score64(value.HighestScore)),
        achieved: String(value.HighestScoreTime ?? 0),
        cleared: String(value.LastClearedTime ?? 0),
        season: value.CurrentRankingSeasonID ?? '',
        seasonTime: String(value.CurrentRankingHighestScoreTime ?? 0),
        seasonScore: String(score64(value.CurrentRankingHighestScore)),
      };
    case FAN_EVENT_RANKINGS:
      return Object.fromEntries(Object.entries(value).filter(([id]) => !id.startsWith('__'))
        .flatMap(([id, event]) => [
          [id, String(score64(event?.BestScore))], [id + ':time', String(event?.BestScoreTime ?? 0)],
        ]));
    default:
      return null;
  }
}

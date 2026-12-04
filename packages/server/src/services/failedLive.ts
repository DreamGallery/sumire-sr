import { createHash } from 'node:crypto';
import { and, eq, lte } from 'drizzle-orm';
import { failedLiveReports } from '../db/schema.ts';
import type { Executor } from '../db/tx.ts';
import type { PreparedLiveInput } from '../live/input.ts';
import { RULESET_VERSION as legacyRules } from '../live/legacy/engine.ts';
import type { LiveInteger } from '../live/score64.ts';
import { prepareSolisBeat, RULESET_VERSION as solisBeatRules } from '../live/solis-beat/engine.ts';
import type { LiveResult } from '../live/types.ts';
import type { LiveFormation } from './liveInput.ts';
import { liveEngine, simulateLive } from './liveScoring.ts';

const hour = 60 * 60 * 1000;
const rulesVersion = { legacy: legacyRules, 'solis-beat': solisBeatRules } as const;

function digest(value: unknown): string {
  const json = JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === 'bigint') return v.toString();
    if (v instanceof Set) return [...v].sort();
    if (v instanceof Map) v = Object.fromEntries(v);
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    }
    return v;
  });
  return createHash('sha256').update(json).digest('hex');
}

function formationKey(input: PreparedLiveInput, formation: LiveFormation, match?: ReturnType<typeof prepareSolisBeat>) {
  const equipment = [...formation.Positions].sort((a, b) => a.Position - b.Position).map(p =>
    [p.Position, p.CardId, p.Part1AccessoryId ?? '', p.Part2AccessoryId ?? '', p.PhotoIds ?? []]);
  const decks = input.Users.map(({ UserDeck: deck }) => [
    deck?.BonusSkills,
    deck?.Cards?.map(({ DisplayCharacterId, DisplayCostumeId, DisplayHairId, ...card }) => card),
  ]);
  if (match) return digest([equipment, decks, match.master, { ...match.input, RNGSeed: undefined }]);
  const { Seed, Users, characters, music, referenceChart, advantage, playerAudienceCharacters, ...legacy } = input;
  return digest([equipment, decks, legacy]);
}

type Challenge = {
  playerId: string;
  tx: Executor;
  stage: readonly (string | number)[];
  cleared?: (report: LiveResult<LiveInteger>) => boolean;
};

/** Called after eligibility and equipment checks, inside the settlement's withPlayerTx lock. */
export async function simulateChallenge(input: PreparedLiveInput, formation: LiveFormation, challenge: Challenge) {
  const { playerId, tx } = challenge;
  const engine = liveEngine();
  const opponents = input.Users.slice(1).map(u => [u.UserId, u.Name]);
  const scope = digest([engine, rulesVersion[engine], challenge.stage, opponents]);
  const match = engine === 'solis-beat' ? prepareSolisBeat(input) : undefined;
  const key = formationKey(input, formation, match);
  const owner = eq(failedLiveReports.playerId, playerId);
  const sameFormation = and(owner, eq(failedLiveReports.challenge, scope), eq(failedLiveReports.formation, key));
  await tx.delete(failedLiveReports).where(and(owner, lte(failedLiveReports.expiresAt, new Date(Date.now()))));
  const [saved] = await tx.select({ report: failedLiveReports.report }).from(failedLiveReports)
    .where(sameFormation);
  // Refresh presentation and account identity for this request. All scoring fields come from the saved run.
  const result = saved ? {
    ...saved.report,
    UserInfos: input.Users.map((u, i) => ({ ...u, UserResult: saved.report.UserInfos![i].UserResult })),
  } : simulateLive(input, engine, match);
  const cleared = challenge.cleared?.(result) ?? (result.Cleared === true);
  if (cleared && saved) {
    await tx.delete(failedLiveReports).where(sameFormation);
  } else if (!cleared && !saved) {
    await tx.insert(failedLiveReports).values({
      playerId, challenge: scope, formation: key, expiresAt: new Date(Date.now() + hour), report: result,
    });
  }
  return { ...result, Cleared: cleared };
}

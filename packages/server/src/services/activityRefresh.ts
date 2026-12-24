import { ERROR_CODE, rejectRequest } from './errors.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { withPlayerTx, type Executor } from '../db/tx.ts';
import { readStructuredRows } from '../db/masterTables.ts';
import { masterActivityAbility } from '../db/masterSchema.ts';
import { getCharacterActivityLevel } from '../master/index.ts';
import { register } from './handlers.ts';
import { accountOf, commonResponse, playerForAccount } from './activity.ts';
import { REFRESH_FIELD, REFRESH_RUN, reconcileRefreshLevel, refreshInfoForHome } from './activityCatalog.ts';
import { activityLevelInfo, activityLevelProgress, reconcileCharacterStamina, validateActivityLineup } from './activityPromotion.ts';
import { getCurrency, spendCurrency } from './currency.ts';
import { ConditionEvaluator } from './conditions.ts';
import { advanceUserMissions, MissionType } from './missionProgress.ts';
import { getSingleton, listElements, putElements, putSingleton } from './playerState.ts';
import { recordActivity } from './salary.ts';
import { score64, scoreValue } from '../live/score64.ts';

async function requireRefresh(playerId: string, rpc: string, tx: Executor): Promise<Decoded> {
  const run = await getSingleton(playerId, REFRESH_RUN, tx);
  if (!run) rejectRequest(`${rpc}: no active refresh`);
  return run;
}

const REFRESH_STAMINA_UP = 3001;

// Every owned card with an unlocked activity ability contributes, even if
// its character isn't in the lineup. Multiple cards can share one ability.
export function refreshBonusPermil(cards: Decoded[], abilities: { Id: string; Levels: unknown }[]): number {
  const levels = new Map(abilities.map(a => [a.Id, a.Levels as Decoded[]]));
  let bonus = 0;
  for (const card of cards) {
    const level = levels.get(card.ActivityAbilityId)?.find(l => l.Level === card.ActivityAbilityLevel);
    if (level?.Type === REFRESH_STAMINA_UP) bonus += Number(level.Value);
  }
  return bonus;
}

export function recoveredStamina(current: number, amount: number, maximum: number, permil: number): number {
  const limit = Math.floor(maximum * Math.max(1000, permil) / 1000);
  return Math.min(current + amount, limit);
}

// The PostgreSQL Setting projection omits this field. Snapshot the multiplier
// before charging so a data update cannot prevent a started run from finishing.
function overflowPermil(): number {
  const value = Number(readStructuredRows('Setting')[0]?.ActivityRefreshOverflowLimitCoefficientPermil);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Activity:StartRefresh: invalid stamina limit');
  return value;
}

register('Activity:StartRefresh', async ctx => {
  const player = await playerForAccount(accountOf(ctx), ctx.name);
  const req = ctx.request ?? {};
  return withPlayerTx(player.id, async tx => {
    const now = Date.now();
    const info = await refreshInfoForHome(player.id, now, new ConditionEvaluator(player.id, now, tx), tx);
    if (info.ActiveRefresh) rejectRequest('Activity:StartRefresh: already active');
    const refresh = info.Refreshes.find((r: Decoded) => r.Id === req.ActivityRefreshId);
    const level = refresh?.Levels.find((l: Decoded) => l.Level === req.ActivityRefreshLevel);
    if (!refresh?.IsUnlocked || !level?.IsUnlocked || level.Level > refresh.Level) {
      rejectRequest('Activity:StartRefresh: unavailable level');
    }
    const cost = Number(level.RequiredGold);
    const end = now + refresh.RequiredMinutes * 60000;
    if (!Number.isSafeInteger(cost) || cost < 0 || !Number.isSafeInteger(end) || end <= now || !(level.RecoveryAmount > 0)) {
      throw new Error('Activity:StartRefresh: invalid refresh settings');
    }
    const { characters, infos } = await validateActivityLineup(
      player.id, level.ActivityPerformanceId, req.CharacterIds ?? [], req.CostumeIds ?? [], req.HairIds ?? [], now, tx,
    );
    const permil = overflowPermil();
    const bonus = refreshBonusPermil(
      await listElements(player.id, 'Cards', tx), await tx.select().from(masterActivityAbility),
    );
    if (!Number.isSafeInteger(bonus) || bonus < 0) throw new Error('Activity:StartRefresh: invalid stamina bonus');
    const updated: Decoded = { Characters: characters };
    if (cost) {
      if (await getCurrency(player.id, 'gold', tx) < cost) {
        rejectRequest('Activity:StartRefresh: insufficient gold', ERROR_CODE.RESOURCE_NOT_ENOUGH);
      }
      await spendCurrency(player.id, 'gold', cost, tx);
      updated.Points = [{ PointType: 1, Amount: await getCurrency(player.id, 'gold', tx) }];
    }
    const missions = new Map<string, Decoded>();
    for (const character of characters) {
      character.InActivity = true;
      const rows = await advanceUserMissions(
        player.id, MissionType.CharacterStartActivityRefreshmentCount, 1, [character.CharacterId], tx,
      );
      for (const row of rows) missions.set(row.MissionId, row);
    }
    updated.Missions = [...missions.values()];
    await putElements(player.id, 'Characters', characters, tx);
    const run = {
      __msg: 'Solis.Common.Proto.Api.RefreshProgress',
      ActivityRefreshId: refresh.Id, ActivityRefreshName: refresh.Name, ActivityRefreshSubName: level.Name,
      ActivityRefreshLevel: level.Level, Characters: infos, StartTime: now, FinishTime: end,
      RequiredMinutes: refresh.RequiredMinutes, RecoveryAmount: level.RecoveryAmount,
      ActivityPerformanceId: level.ActivityPerformanceId, SubGenre: level.SubGenre,
    };
    // The client applies support abilities to the base amount for its preview.
    await putSingleton(player.id, REFRESH_RUN, { ...run, OverflowPermil: permil, BonusPermil: bonus }, tx);
    return { __msg: ctx.responseShape, Progress: run, CommonResponse: commonResponse(updated) };
  });
}, { ownsState: true });

register('Activity:LoadRefresh', async ctx => {
  const player = await playerForAccount(accountOf(ctx), ctx.name);
  return withPlayerTx(player.id, async tx => ({
    __msg: ctx.responseShape,
    Progress: await requireRefresh(player.id, ctx.name, tx),
    CommonResponse: commonResponse({}),
  }));
});

register('Activity:FinishRefresh', async ctx => {
  const player = await playerForAccount(accountOf(ctx), ctx.name);
  return withPlayerTx(player.id, async tx => {
    const run = await requireRefresh(player.id, ctx.name, tx);
    const now = Date.now();
    if (now < run.FinishTime) rejectRequest('Activity:FinishRefresh: not yet complete');
    const info = await getSingleton(player.id, REFRESH_FIELD, tx);
    const refresh = info?.Refreshes.find((r: Decoded) => r.Id === run.ActivityRefreshId);
    if (!info || !refresh) throw new Error('Activity:FinishRefresh: missing catalog entry');
    const roster = new Map((await listElements(player.id, 'Characters', tx)).map(c => [c.CharacterId, c]));
    const permil = run.OverflowPermil ?? overflowPermil();
    const amount = Math.floor(run.RecoveryAmount * (1000 + (run.BonusPermil ?? 0)) / 1000);
    const characters: Decoded[] = [];
    for (const slot of run.Characters) {
      const character = roster.get(slot.CharacterId);
      if (!character?.InActivity) throw new Error('Activity:FinishRefresh: missing participant');
      const level = await getCharacterActivityLevel(character.ActivityLevel || 1);
      if (!level?.MaxStamina) throw new Error('Activity:FinishRefresh: invalid activity level');
      character.ActivityStamina = recoveredStamina(character.ActivityStamina ?? 0, amount, level.MaxStamina, permil);
      character.StaminaUpdatedTime = run.FinishTime;
      character.InActivity = false;
      // Natural recovery resumes when the activity ends, even if collected later.
      await reconcileCharacterStamina(character, now);
      characters.push(character);
    }
    const before = activityLevelInfo(refresh.Level, refresh.Exp ?? 0, false);
    const maxLevel = Math.max(refresh.Level, ...refresh.Levels.filter((l: Decoded) => l.IsUnlocked).map((l: Decoded) => l.Level));
    const next = Number(refresh.NextLevelRequiredExp ?? 0);
    const exp = Number(refresh.Exp ?? 0) + 1;
    refresh.Exp = next ? Math.min(next, exp) : exp;
    const advanced = reconcileRefreshLevel(refresh);
    const locked = !advanced && next > 0 && exp >= next && refresh.Levels.some((l: Decoded) => l.Level > refresh.Level);
    const after = activityLevelInfo(refresh.Level, refresh.Exp, locked);
    const requirements: Record<number, number> = {};
    if (next > 0) requirements[before.Level] = next;
    if (refresh.NextLevelRequiredExp > 0) requirements[after.Level] = refresh.NextLevelRequiredExp;
    const total = await getSingleton(player.id, 'TotalCount', tx) ?? {};
    total.ActivityRefreshCount = scoreValue(score64(total.ActivityRefreshCount) + 1n);
    await putElements(player.id, 'Characters', characters, tx);
    await putSingleton(player.id, 'TotalCount', total, tx);
    await putSingleton(player.id, REFRESH_FIELD, info, tx);
    // Closing a previous month must see the still-active run before it is removed.
    await recordActivity(player.id, run.StartTime, run.FinishTime, characters.length, now, tx);
    await putSingleton(player.id, REFRESH_RUN, null, tx);
    return {
      __msg: ctx.responseShape,
      ActivityLevelProgress: {
        ...activityLevelProgress(maxLevel, before, after),
        NextLevelRequiredExpMap: requirements,
      },
      Characters: run.Characters, CommonResponse: commonResponse({ Characters: characters, TotalCount: total }),
    };
  });
}, { ownsState: true });

import '@sumire-sr/protocol/gen/registry.ts';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { decodeMessage, msgRegistry, Reader, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { db, client } from '../db/client.ts';
import { accounts, players, playerSalary } from '../db/schema.ts';
import { getActivityPromotion, getArea, getSetting, listSalaries } from '../master/index.ts';
import { deleteTestPlayers, isDatabaseUnreachable } from '../testing/deleteTestPlayers.ts';
import { AppRpcError, ERROR_ACTION, ERROR_CODE } from './errors.ts';
import { getCurrency } from './currency.ts';
import { getHandler, type RpcContext } from './handlers.ts';
import { getCorpusResponses, loadCorpus } from './replay/corpus.ts';
import { getSingleton, listElements, putElements, putSingleton } from './playerState.ts';
import { REFRESH_FIELD, reconcileRefreshLevel, refreshInfoForHome } from './activityCatalog.ts';
import { ConditionEvaluator } from './conditions.ts';
import { reconcileCharacterStamina } from './activityPromotion.ts';
import { recoveredStamina, refreshBonusPermil } from './activityRefresh.ts';

after(async () => { await client.end({ timeout: 5 }); });

test('refresh support stacks by owned card at the unlocked ability level', () => {
  const abilities = [
    { Id: 'support', Levels: [{ Level: 1, Type: 3001, Value: 10 }, { Level: 5, Type: 3001, Value: 40 }] },
    { Id: 'other', Levels: [{ Level: 1, Type: 2001, Value: 100 }] },
  ];
  const cards = Array.from({ length: 25 }, () => ({ ActivityAbilityId: 'support', ActivityAbilityLevel: 5 }));
  assert.equal(refreshBonusPermil(cards, abilities), 1000);
  assert.equal(refreshBonusPermil([
    { ActivityAbilityLevel: 5 },
    { ActivityAbilityId: 'support', ActivityAbilityLevel: 1 },
    { ActivityAbilityId: 'other', ActivityAbilityLevel: 1 },
  ], abilities), 10);
});

test('refresh stamina honors the overflow limit and never caps below the master maximum', () => {
  assert.equal(recoveredStamina(323, 1000, 1440, 1500), 1323);
  assert.equal(recoveredStamina(1323, 1000, 1440, 1500), 2160);
  assert.equal(recoveredStamina(1323, 1000, 1440, 0), 1440);
  assert.equal(recoveredStamina(801, 1000, 801, 1500), 1201);
});

test('a capped refresh advances once when the next destination opens', () => {
  const refresh = {
    Level: 1, Exp: 1, NextLevelRequiredExp: 1,
    Levels: [{ Level: 1, IsUnlocked: true }, { Level: 2, IsUnlocked: false }, { Level: 3, IsUnlocked: true }],
  };
  assert.equal(reconcileRefreshLevel(refresh), false);
  refresh.Levels[1].IsUnlocked = true;
  assert.equal(reconcileRefreshLevel(refresh), true);
  assert.deepEqual([refresh.Level, refresh.Exp], [2, 0]);
  assert.equal(reconcileRefreshLevel(refresh), false);
  refresh.NextLevelRequiredExp = 7;
  refresh.Exp = 6;
  assert.equal(reconcileRefreshLevel(refresh), false);
  refresh.Exp++;
  assert.equal(reconcileRefreshLevel(refresh), true);
  assert.deepEqual([refresh.Level, refresh.Exp, refresh.NextLevelRequiredExp], [3, 0, 0]);
});

test('promotion stamina starts recovering at final claim and salary stops at the work end', async t => {
  if (!process.env.SUMIRE_DATA_DIR) return t.skip('requires seeded activity masters');
  const promotion = 'act-pro-01';
  let setting;
  try {
    setting = await getSetting();
    if (!setting || !(await listSalaries()).length || !await getActivityPromotion(promotion)) {
      return t.skip('requires seeded master tables');
    }
  } catch (err) {
    if (isDatabaseUnreachable(err)) return t.skip('requires PostgreSQL');
    throw err;
  }
  const step = Number(setting.SecondsPerActivityPromotionStep) * 1000;
  const tick = Number(setting.CharacterSecondToRecover) * 1000;
  assert.ok(step > 0 && tick > 0);
  const accountId = 'test-promotion-' + randomUUID();
  const id = 'test-promotion-player-' + randomUUID();
  const call = async (method: string) => {
    const name = 'Activity:' + method;
    return await getHandler(name)({
      name, request: {}, responseShape: 'Solis.Common.Proto.Api.Activity' + method + 'Response',
      auth: { ok: true, claims: { sub: accountId } },
    } as RpcContext) as Decoded;
  };
  let now = Date.UTC(2026, 5, 10);
  t.mock.method(Date, 'now', () => now);
  try {
    await db.insert(accounts).values({ id: accountId, displayName: 'Promotion test' });
    await db.insert(players).values({ id, accountId, name: 'Promotion test' });
    await putSingleton(id, 'User', { Name: 'Promotion test' });
    const lineup = ['a', 'b', 'c'].map(CharacterId => ({ CharacterId }));
    let worked = 0;
    for (const elapsed of [3 * step, 9 * step, 9 * step + 10 * tick]) {
      const start = now;
      await putElements(id, 'Characters', lineup.map(c => ({
        ...c, ActivityLevel: 1, ActivityStamina: 7, InActivity: true, StaminaUpdatedTime: start,
      })));
      await putSingleton(id, 'ActivityPromotion', {
        Run: {
          ActivityPromotionId: promotion, Characters: lineup, StartTime: start, FinishTime: start + 9 * step,
          CompletedStep: 0, StepConsumptionStamina: 2, StepRewardGold: 0, StepRewardManagerExp: 0,
          StepRewardActivityExp: 0, StepRewardCharacterActivityExp: 0, StepRewardCardEnhanceItem: 0,
          RewardGoldAmount: 0, RewardCardEnhanceItemAmount: 0, Rewards: [], CampaignEffects: [],
        },
      });
      now = start + Math.min(elapsed, 9 * step);
      const interim = await call('ReceivePromotionReward');
      assert.ok(interim.CommonResponse.UpdatedData.Characters.every((c: Decoded) => c.InActivity));
      now = start + elapsed;
      const claim = await call('FinishPromotion');
      const steps = Math.min(9, elapsed / step);
      assert.equal(claim.TotalSteps, steps);
      const remaining = 7 - 2 * (steps / 3);
      assert.ok(claim.CommonResponse.UpdatedData.Characters.every((c: Decoded) =>
        !c.InActivity && c.ActivityStamina === remaining && Number(c.StaminaUpdatedTime) === now));
      await assert.rejects(call('FinishPromotion'), /no promotion is active/);
      const stored = await listElements(id, 'Characters');
      assert.equal(stored.length, 3);
      for (const c of stored) {
        assert.equal(await reconcileCharacterStamina(c, now + tick - 1), false);
        assert.equal(await reconcileCharacterStamina(c, now + tick), true);
        assert.equal(c.ActivityStamina, remaining + 1);
      }
      worked += steps * step * lineup.length;
      const [salary] = await db.select().from(playerSalary).where(eq(playerSalary.playerId, id));
      assert.equal(salary?.activityMillis, BigInt(worked));
    }
  } finally {
    await deleteTestPlayers([id], [accountId]);
  }
});

test('refresh charges once and releases the selected lineup only on completion', async t => {
  if (!process.env.SUMIRE_DATA_DIR) return t.skip('requires activity captures');
  loadCorpus();
  const bytes = getCorpusResponses('Activity:StartRefresh')[0];
  if (!bytes) return t.skip('requires the refresh catalog capture');
  const shape = msgRegistry.get('Solis.Common.Proto.Api.ActivityStartRefreshResponse')!;
  const ref = decodeMessage(shape, new Reader(bytes)).Progress;
  const areaId = 'area-main-009';
  try {
    if (!(await listSalaries()).length || !await getArea(areaId)) return t.skip('requires seeded master tables');
  } catch (err) {
    if (isDatabaseUnreachable(err)) return t.skip('requires PostgreSQL');
    throw err;
  }

  const accountId = 'test-refresh-' + randomUUID();
  const id = 'test-refresh-player-' + randomUUID();
  const call = (method: string, request: Decoded = {}) => {
    const name = 'Activity:' + method;
    return Promise.resolve(getHandler(name)({
      name, request, responseShape: 'Solis.Common.Proto.Api.Activity' + method + 'Response',
      auth: { ok: true, claims: { sub: accountId } },
    } as RpcContext)) as Promise<Decoded>;
  };
  const lineup: Decoded[] = ref.Characters;
  const start = () => call('StartRefresh', {
    ActivityRefreshId: ref.ActivityRefreshId, ActivityRefreshLevel: ref.ActivityRefreshLevel,
    CharacterIds: lineup.map(c => c.CharacterId), CostumeIds: lineup.map(c => c.CostumeId), HairIds: lineup.map(c => c.HairId),
  });
  t.mock.method(Date, 'now', () => Number(ref.StartTime));
  try {
    await db.insert(accounts).values({ id: accountId, displayName: 'Refresh test' });
    await db.insert(players).values({ id, accountId, name: 'Refresh test', gold: 120000 });
    await putSingleton(id, 'User', { Name: 'Refresh test' });
    await putElements(id, 'Characters', lineup.map(c => ({ CharacterId: c.CharacterId, ActivityLevel: 9, ActivityStamina: 4 })));
    await putElements(id, 'Costumes', lineup.map(c => ({ CostumeId: c.CostumeId })));
    await putElements(id, 'Hairs', lineup.map(c => ({ HairId: c.HairId })));
    await assert.rejects(start(), /unavailable level/);
    const area = await getArea(areaId);
    await putElements(id, 'Areas', [{ AreaId: areaId, ClearQuestCount: (area!.QuestIds as string[]).length }]);
    const attempts = await Promise.allSettled([start(), start()]);
    assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(await getCurrency(id, 'gold'), 60000);
    const { Progress } = await call('LoadRefresh');
    assert.equal(Progress.FinishTime, ref.FinishTime);
    assert.equal(Progress.RecoveryAmount, ref.RecoveryAmount);
    assert.ok((await listElements(id, 'Characters')).every(c => c.InActivity));
    await assert.rejects(call('FinishRefresh'), (error: unknown) =>
      error instanceof AppRpcError && error.code === ERROR_CODE.CONDITION_INVALID &&
      error.action === ERROR_ACTION.CONTINUE_DIALOG && /not yet complete/.test(error.message));
    // 319 natural ticks after the cafe ends, with a partial tick carried forward.
    const lastTick = Number(ref.FinishTime) + 319 * 30000;
    t.mock.method(Date, 'now', () => lastTick + 1000);
    const result = await call('FinishRefresh');
    assert.equal(result.ActivityLevelProgress.After.NextLevelLocked, true);
    assert.equal(result.CommonResponse.UpdatedData.TotalCount.ActivityRefreshCount, 1);
    assert.ok((await listElements(id, 'Characters')).every(c =>
      !c.InActivity && c.ActivityStamina === 1323 && Number(c.StaminaUpdatedTime) === lastTick));
    await assert.rejects(call('FinishRefresh'), /no active refresh/);

    const home = () => refreshInfoForHome(id, Date.now(), new ConditionEvaluator(id, Date.now()), db);
    const legacy = await home();
    assert.deepEqual(legacy.Refreshes.map((r: Decoded) => r.Levels.length), [2, 2]);
    await putSingleton(id, REFRESH_FIELD, legacy);
    const unlock = async (n: string) => {
      const areaId = 'area-main-' + n;
      const area = await getArea(areaId);
      await putElements(id, 'Areas', [{ AreaId: areaId, ClearQuestCount: (area!.QuestIds as string[]).length }]);
    };
    await unlock('014');
    await unlock('021');
    await unlock('026');
    const visible = await home();
    assert.equal(legacy.Refreshes[0].Level, 1);
    assert.equal(legacy.Refreshes[0].Exp, 1);
    assert.equal(visible.Refreshes[0].Level, 2);
    assert.equal(visible.Refreshes[0].Exp, 0);
    assert.ok(visible.Refreshes.every((r: Decoded) => r.Levels.length === 3 && !r.Levels[2].IsUnlocked));
    const stored = await getSingleton(id, REFRESH_FIELD);
    assert.ok(stored?.Refreshes.every((r: Decoded) => r.Levels.length === 4));
    await unlock('030');
    await unlock('035');
    const next = await home();
    assert.ok(next.Refreshes.every((r: Decoded) => r.Levels[2].IsUnlocked));
    assert.equal(next.Refreshes[0].Levels[3].IsUnlocked, false);
    assert.equal(next.Refreshes[1].Levels.length, 3);
    await unlock('061');
    await unlock('084');
    const complete = await home();
    assert.ok(complete.Refreshes.every((r: Decoded) => r.Levels.length === 4 && r.Levels[3].IsUnlocked));
    await assert.rejects(call('StartRefresh', {
      ActivityRefreshId: ref.ActivityRefreshId, ActivityRefreshLevel: 3,
    }), /unavailable level/);
    const support = { CardId: 'support', ActivityAbilityId: 'aab-refresh_stamina_up' };
    await putElements(id, 'Cards', [{ ...support, ActivityAbilityLevel: 1 }]);
    await putElements(id, 'Characters', lineup.map(c => ({ CharacterId: c.CharacterId, ActivityLevel: 9, ActivityStamina: 100 })));
    const second = await start();
    assert.equal(second.Progress.RecoveryAmount, 1000);
    await putElements(id, 'Cards', [{ ...support, ActivityAbilityLevel: 5 }]);
    t.mock.method(Date, 'now', () => Number(second.Progress.FinishTime));
    const { ActivityLevelProgress: progress } = await call('FinishRefresh');
    assert.ok((await listElements(id, 'Characters')).every(c => c.ActivityStamina === 1110));
    const saved = (await home()).Refreshes[0];
    assert.equal(progress.Before.Level, 2);
    assert.equal(progress.After.Level, 3);
    assert.equal(saved.Level, progress.After.Level);
    assert.equal(saved.Exp, progress.After.Exp);
    assert.equal(progress.NextLevelRequiredExpMap[saved.Level], saved.NextLevelRequiredExp);
  } finally {
    await deleteTestPlayers([id], [accountId]);
  }
});

import '@sumire-sr/protocol/gen/registry.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import HOME_ENTER from '@sumire-sr/protocol/gen/Solis_Common_Proto_Api_HomeEnterResponse.ts';
import { decodeMessage, Reader, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { client, db } from '../db/client.ts';
import { readStructuredRows, STRUCTURED_DIR } from '../db/masterTables.ts';
import { accounts, players } from '../db/schema.ts';
import { getArea, getItem, getReward, listSalaries } from '../master/index.ts';
import { applyGrants } from '../master/reward.ts';
import { deleteTestPlayers, isDatabaseUnreachable } from '../testing/deleteTestPlayers.ts';
import { FAN_EVENT_FIELD, FAN_EVENT_RANKINGS, FAN_EVENT_RUN } from './activityCatalog.ts';
import './home.ts';
import './fanEvent.ts';
import './fanEventSteps.ts';
import './fanEventFinish.ts';
import { getHandler, type RpcContext } from './handlers.ts';
import { getItemAmount } from './inventory.ts';
import { getSingleton, listElements, putElements, putSingleton } from './playerState.ts';

after(async () => { await client.end({ timeout: 5 }); });

test('recipe drops accumulate on an empty record and return one final quantity per recipe', async t => {
  try {
    await client`select 1`;
  } catch (err) {
    if (isDatabaseUnreachable(err)) return t.skip('requires PostgreSQL');
    throw err;
  }
  const accountId = 'test-recipe-account-' + randomUUID();
  const id = 'test-recipe-player-' + randomUUID();
  const drop = (resourceId: string, amount: number) => ({ resourceType: 27, resourceId, amount });
  try {
    await db.insert(accounts).values({ id: accountId, displayName: 'Recipe test' });
    await db.insert(players).values({ id, accountId, name: 'Recipe test' });
    await putElements(id, 'PhotoRecipes', [{ PhotoRecipeId: 'empty' }]);
    const { results, updated } = await applyGrants(id, [drop('empty', 1), drop('new', 2), drop('empty', 3)]);
    assert.deepEqual(results.map(r => [r.BeforeAmount, r.AfterAmount, r.IsNew]), [
      [0, 1, true], [0, 2, true], [1, 4, false],
    ]);
    assert.deepEqual(updated?.PhotoRecipes.map((r: Decoded) => [r.PhotoRecipeId, r.Amount]), [
      ['empty', 4], ['new', 2],
    ]);
    await applyGrants(id, [drop('new', 1)]);
    const stored = await listElements(id, 'PhotoRecipes');
    assert.deepEqual(Object.fromEntries(stored.map(r => [r.PhotoRecipeId, Number(r.Amount)])), { empty: 4, new: 3 });
  } finally {
    await deleteTestPlayers([id], [accountId]);
  }
});

test('a fan event persists its steps and settles exactly once after background completion', async t => {
  if (!process.env.SUMIRE_DATA_DIR || !['ActivityFanEvent', 'Setting', 'Costume'].every(name =>
    existsSync(join(STRUCTURED_DIR, name + '.json')))) return t.skip('requires fan event master data');
  const eventId = 'act-fan-01';
  const areaId = 'area-main-007';
  const fever = 'item-act_super_mode';
  let clearCount: number;
  try {
    const area = await getArea(areaId);
    if (!Array.isArray(area?.QuestIds) || !await getItem(fever) || !await getReward('rd-act-fan-01-lv1') ||
      !(await listSalaries()).length) return t.skip('requires seeded master tables');
    clearCount = area.QuestIds.length;
  } catch (err) {
    if (isDatabaseUnreachable(err)) return t.skip('requires PostgreSQL');
    throw err;
  }

  const accountId = 'test-fan-account-' + randomUUID();
  const id = 'test-fan-player-' + randomUUID();
  const rpc = (name: string, request: Decoded, responseShape: string) => getHandler(name)({
    name, request, responseShape, auth: { ok: true, claims: { sub: accountId } },
  } as RpcContext);
  const call = async (method: string, request: Decoded = {}) =>
    await rpc('Activity:' + method, request, 'Solis.Common.Proto.Api.Activity' + method + 'Response') as Decoded;
  const ids = readStructuredRows('Setting')[0].TutorialActivityFanEventCharacterIds as string[];
  const costumes = readStructuredRows('Costume');
  const lineup = ids.map(CharacterId => {
    const costume = costumes.find(c => c.CharacterId === CharacterId && c.CostumeTypeId === 'idol' && c.DefaultHairId);
    assert.ok(costume);
    return { CharacterId, CostumeId: costume.Id, HairId: costume.DefaultHairId };
  });
  const home = async (skipUpdate: boolean) => {
    const encoded = await rpc('Home:Enter', { SkipUpdate: Number(skipUpdate) }, HOME_ENTER.name);
    assert.ok(Buffer.isBuffer(encoded));
    return decodeMessage(HOME_ENTER, new Reader(encoded)).FanEventInfo;
  };
  const start = () => call('StartFanEvent', {
    ActivityFanEventId: eventId, CharacterIds: ids,
    CostumeIds: lineup.map(c => c.CostumeId), HairIds: lineup.map(c => c.HairId),
  });
  const fetch = () => call('FetchFanEventSteps', { Steps: [0, 0, 0] });
  const save = (points: number) => call('SaveFanEvent', {
    CharacterResults: ids.map((CharacterId, i) => ({
      CharacterId, StepResults: [{ Step: 1, ActivityPoint: i === 2 ? points : 80 }],
    })),
    UseItemId: fever,
  });
  let now = Date.UTC(2026, 5, 11, 12);
  t.mock.method(Date, 'now', () => now);
  try {
    await db.insert(accounts).values({ id: accountId, displayName: 'Fan event test' });
    await db.insert(players).values({ id, accountId, name: 'Fan event test' });
    await putSingleton(id, 'User', { Name: 'Fan event test', ManagerLevel: 1 });
    await putElements(id, 'Characters', ids.map(CharacterId => ({
      CharacterId, ActivityLevel: 9, ActivityStamina: 603, StaminaUpdatedTime: now,
    })));
    await putElements(id, 'Costumes', lineup.map(({ CostumeId }) => ({ CostumeId })));
    await putElements(id, 'Hairs', lineup.map(({ HairId }) => ({ HairId })));
    await putElements(id, 'Items', [{ ItemId: fever, Amount: 1 }]);
    await assert.rejects(start(), /locked/);
    await putElements(id, 'Areas', [{ AreaId: areaId, ClearQuestCount: clearCount, LastClearedTime: now }]);
    assert.equal((await home(true)).FanEvents.length, 3);
    const { Progress } = await start();
    const active = await home(true);
    assert.equal(active.FanEvents, undefined);
    assert.deepEqual(active.ActiveFanEvent.CharacterIds, ids);
    assert.equal((await home(false)).FanEvents.length, 3);
    assert.equal(Progress.Characters.length, 3);
    assert.ok(Progress.Characters.every((c: Decoded) => c.MaxStep === 75));
    assert.ok((await listElements(id, 'Characters')).every(c => c.InActivity));
    await assert.rejects(start(), /already active/);
    const plan = await fetch();
    assert.equal(plan.CharacterSteps.length, 3);
    assert.deepEqual((await fetch()).CharacterSteps, plan.CharacterSteps);

    const run = await getSingleton(id, FAN_EVENT_RUN);
    assert.ok(run);
    await assert.rejects(save(80), /not elapsed/);
    now += run.ForegroundMillis;
    await assert.rejects(save(-1), /point gain/);
    // The FEVER item in this request only affects subsequent steps.
    const before = await getSingleton(id, FAN_EVENT_RANKINGS);
    await assert.rejects(save(run.BasePoints[ids[2]] + 1), /exceeds maximum/);
    assert.deepEqual(await getSingleton(id, FAN_EVENT_RANKINGS), before);
    assert.deepEqual(await getSingleton(id, FAN_EVENT_RUN), run);
    assert.equal(await getItemAmount(id, fever), 1);
    const saved = await save(80);
    assert.equal(saved.CharacterSteps.length, 3);
    assert.equal(await getItemAmount(id, fever), 0);
    await assert.rejects(save(80), /sequential/);
    const loaded = (await call('LoadFanEvent')).Progress;
    assert.ok(loaded.UsedSuperModeItem);
    assert.ok(loaded.Characters.every((c: Decoded) =>
      c.CompletedStep === 1 && c.ActivityPoint === 80 && c.ActivityStamina === 595));
    assert.equal(Number((await getSingleton(id, FAN_EVENT_RANKINGS))?.[eventId].BestScore), 240);

    // XP can have filled the locked level before its main-area gate clears.
    const catalog = await getSingleton(id, FAN_EVENT_FIELD);
    assert.ok(catalog);
    const handshake = catalog.FanEvents.find((e: Decoded) => e.Id === eventId);
    assert.equal(handshake.Level, 1);
    handshake.Exp = handshake.NextLevelRequiredExp;
    await putSingleton(id, FAN_EVENT_FIELD, catalog);
    const area8 = await getArea('area-main-008');
    assert.ok(Array.isArray(area8?.QuestIds));
    await putElements(id, 'Areas', [{
      AreaId: 'area-main-008', ClearQuestCount: area8.QuestIds.length, LastClearedTime: now,
    }]);

    const end = Math.max(...loaded.Characters.map((c: Decoded) => Number(c.FinishTime)));
    now = end - 1;
    await assert.rejects(call('FinishFanEvent'), /not complete/);
    assert.equal(await getItemAmount(id, 'item-card_enhance'), 0);
    now = end;
    const pending = await home(true);
    assert.equal(pending.ActiveFanEvent.FinishTime, end);
    assert.equal(pending.FanEvents, undefined);
    const complete = (await call('LoadFanEvent')).Progress;
    const members: Decoded[] = complete.Characters;
    assert.ok(members.every(c => c.CompletedStep === 75 && c.ActivityStamina === 3 && c.ActivityPoint > 80));
    assert.deepEqual((await call('LoadFanEvent')).Progress, complete);
    const score = members.reduce((sum, c) => sum + c.ActivityPoint, 0);
    // Waiting to collect cannot turn time saved by foreground steps back into work.
    const worked = members.reduce((sum, c) => sum + Number(c.FinishTime) - Number(complete.StartTime), 0);
    assert.ok(worked < 3 * 75 * run.BackgroundMillis);
    now += 3600000;
    const results = await Promise.allSettled([call('FinishFanEvent'), call('FinishFanEvent')]);
    const success = results.filter(r => r.status === 'fulfilled');
    assert.equal(success.length, 1);
    const duplicate = results.find(r => r.status === 'rejected');
    assert.match(String(duplicate?.reason), /no active fan event/);
    const result = success[0].value;
    assert.equal(result.ActivityPoint, score);
    const [salary] = await client`select activity_millis from player_salary where player_id = ${id} and year_month = 202606`;
    assert.equal(Number(salary.activity_millis), worked);
    assert.deepEqual(result.CommonResponse.UpdatedData.Notifications, [{ NotificationType: 1, Valid: false }]);
    const level = result.ActivityLevelProgress;
    assert.equal(level.Before.Level, 2);
    assert.equal(level.Before.Exp ?? 0, 0);
    assert.equal(level.After.Level, 2);
    assert.equal(level.After.Exp, 75 * 3 * 3);
    assert.equal(level.NextLevelRequiredExpMap[1], 800);
    assert.equal(level.NextLevelRequiredExpMap[2], 800);
    assert.ok(result.Rewards.some((r: Decoded) => r.ResourceType === 14 && Number(r.Amount) > 0));
    for (const item of ['item-card_enhance', 'item-card_skill', 'item-gacha_ticket_piece-area-02']) {
      const reward = result.Rewards.find((r: Decoded) => r.ResourceType === 1 && r.ResourceId === item);
      assert.ok(Number(reward?.Amount) > 0, item);
      assert.equal(await getItemAmount(id, item), Number(reward.Amount));
    }
    assert.equal(await getSingleton(id, FAN_EVENT_RUN), null);
    const settled = await home(true);
    assert.equal(settled.ActiveFanEvent, undefined);
    assert.equal(settled.FanEvents.length, 3);
    await assert.rejects(call('FinishFanEvent'), /no active fan event/);
    assert.equal(Number((await getSingleton(id, 'TotalCount'))?.ActivityFanEventCount), 1);
    assert.ok((await listElements(id, 'Characters')).every(c => !c.InActivity && c.ActivityStamina === 3));
    const best = (await getSingleton(id, FAN_EVENT_RANKINGS))?.[eventId];
    assert.equal(Number(best.BestScore), score);
    assert.deepEqual(best.CharacterIds, ids);
    assert.equal((await getSingleton(id, 'ActivityFanEventProgress'))?.BestScoreRankType, result.RankType);
  } finally {
    await deleteTestPlayers([id], [accountId]);
  }
});

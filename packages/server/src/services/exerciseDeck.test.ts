import '@sumire-sr/protocol/gen/registry.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { client, db } from '../db/client.ts';
import { readStructuredRows, STRUCTURED_DIR } from '../db/masterTables.ts';
import { accounts, players } from '../db/schema.ts';
import { getArea } from '../master/index.ts';
import { deleteTestPlayers, isDatabaseUnreachable } from '../testing/deleteTestPlayers.ts';
import './exercise.ts';
import { getItemAmount } from './inventory.ts';
import { exerciseAppearances, exerciseRental } from './exerciseDeck.ts';
import { getHandler, type RpcContext } from './handlers.ts';
import { listElements, putElements } from './playerState.ts';

after(async () => { await client.end({ timeout: 5 }); });

test('rental appearances reserve later characters before replacing duplicates', () => {
  const roster = ['a', 'b', 'c', 'd', 'e'].map(CharacterId => ({ CharacterId }));
  const ids = ['c', 'c', 'a', 'c', 'b'];
  const result = exerciseAppearances(ids, roster);
  assert.deepEqual(result.map(c => c.CharacterId), ['c', 'd', 'a', 'e', 'b']);
  assert.deepEqual(ids, ['c', 'c', 'a', 'c', 'b']);
  assert.throws(() => exerciseAppearances(ids, roster.slice(0, 4)), /missing rental appearance/);
});

const skip = !process.env.SUMIRE_DATA_DIR || !existsSync(join(STRUCTURED_DIR, 'Exercise.json'))
  ? 'requires exercise master data' : false;

function lesson(number: number): Decoded {
  const row = readStructuredRows('Exercise').find(r => r.Order === number);
  assert.ok(row);
  return row;
}

test('saving accepts incomplete edits, starting needs all five unique slots', { skip }, () => {
  const first = lesson(1);
  const fixed = exerciseRental(first, [], false);
  assert.equal(fixed.positions.length, 3);
  const fourth = { Position: 4, CardId: 'card-ski-03-schl-00' };
  const fifth = { Position: 5, CardId: 'card-chs-03-schl-00' };
  assert.equal(exerciseRental(first, [fourth], false).positions.length, 4);
  assert.throws(() => exerciseRental(first, [fourth], true), /all five/);
  assert.throws(() => exerciseRental(first, [{ ...fourth, Position: 1 }], false), /fixed position/);
  assert.throws(() => exerciseRental(first, [fourth, { ...fifth, Position: 4 }], false), /position/);
  assert.throws(() => exerciseRental(first, [fourth, { ...fifth, CardId: fourth.CardId }], false), /duplicate card/);
  assert.throws(() => exerciseRental(first, [{ ...fourth, CardId: 'card-ktn-04-casl-00' }], false), /unavailable/);
  const input = [fifth, fourth];
  const rental = exerciseRental(first, input, true);
  assert.deepEqual(rental.positions.map(p => p.Position), [1, 2, 3, 4, 5]);
  assert.equal(rental.cards.size, 5);
  assert.deepEqual(input, [fifth, fourth]);
});

test('rental equipment is limited to the lesson stock and the appropriate slot', { skip }, () => {
  const accessories = lesson(5);
  const a = { Position: 1, CardId: 'card-ktn-04-casl-00', Part1AccessoryId: 'ac-1-visual-04' };
  const b = { Position: 4, CardId: 'card-suz-04-casl-00', Part1AccessoryId: 'ac-1-vocal-04' };
  assert.equal(exerciseRental(accessories, [a, b], true).positions.length, 5);
  assert.throws(() => exerciseRental(accessories, [a, { ...b, Part1AccessoryId: a.Part1AccessoryId }], true), /already used/);
  assert.throws(() => exerciseRental(accessories, [{ ...a, Part1AccessoryId: '', Part2AccessoryId: a.Part1AccessoryId }], false), /slot/);
  const photos = lesson(6);
  const c = { Position: 3, CardId: 'card-ktn-04-casl-00', PhotoAllInOneIds: ['phot-exercise-07-03', 'phot-exercise-07-02'] };
  const d = { Position: 4, CardId: 'card-mei-04-casl-00', PhotoAllInOneIds: ['phot-exercise-07-01'] };
  assert.equal(exerciseRental(photos, [c, d], true).positions.length, 5);
  assert.throws(() => exerciseRental(photos, [c, { ...d, PhotoAllInOneIds: ['phot-exercise-07-02'] }], true), /already used/);
  assert.throws(() => exerciseRental(photos, [{ ...c, PhotoAllInOneIds: ['player-photo'] }], false), /unavailable/);
});

test('Exercise saves only editable positions for the owner and resolves the five live assets', { skip }, async t => {
  const areaId = 'area-main-003';
  let count: number;
  try {
    const area = await getArea(areaId);
    if (!Array.isArray(area?.QuestIds) || !await getArea('area-exercise')) return t.skip('requires seeded master tables');
    count = area.QuestIds.length;
  } catch (err) {
    if (isDatabaseUnreachable(err)) return t.skip('requires PostgreSQL');
    throw err;
  }
  const users = [0, 1].map(() => ({ id: 'test-exercise-' + randomUUID(), accountId: 'test-account-' + randomUUID() }));
  const call = (method: string, request: Decoded = {}, owner = users[0]) => {
    const name = 'Exercise:' + method;
    return Promise.resolve(getHandler(name)({
      name, request, responseShape: 'Solis.Common.Proto.Api.Exercise' + method + 'Response',
      auth: { ok: true, claims: { sub: owner.accountId } },
    } as RpcContext)) as Promise<Decoded>;
  };
  const first = { ExerciseId: lesson(1).Id };
  const fourth = { Position: 4, CardId: 'card-ski-03-schl-00' };
  const fifth = { Position: 5, CardId: 'card-chs-03-schl-00' };
  const positions = async (owner = users[0]) => {
    const top = await call('Top', {}, owner);
    return top.Exercises.find((e: Decoded) => e.ExerciseId === first.ExerciseId).Positions ?? [];
  };
  try {
    await db.insert(accounts).values(users.map(u => ({ id: u.accountId, displayName: 'Exercise test' })));
    await db.insert(players).values(users.map(u => ({ ...u, name: 'Exercise test' })));
    await assert.rejects(call('SaveDeck', first), /lesson unavailable/);
    for (const user of users) {
      await putElements(user.id, 'Areas', [{ AreaId: areaId, ClearQuestCount: count, LastClearedTime: Date.now() }]);
    }
    await assert.rejects(call('SaveDeck', { ExerciseId: lesson(2).Id }), /lesson unavailable/);
    await call('SaveDeck', { ...first, Positions: [fourth] });
    await assert.rejects(call('ListAsset', first), /all five/);
    await call('SaveDeck', { ...first, Positions: [fifth, fourth] });
    await assert.rejects(call('SaveDeck', { ...first, Positions: [fourth, fourth] }), /position/);
    assert.deepEqual((await positions()).map(({ Position, CardId }: Decoded) => ({ Position, CardId })), [fourth, fifth]);
    assert.deepEqual(await positions(users[1]), []);
    const { CharacterAssets } = await call('ListAsset', first);
    assert.equal(CharacterAssets.length, 5);
    assert.ok(CharacterAssets.every((asset: Decoded) => asset.CharacterId && asset.CostumeId && asset.HairId));
    assert.deepEqual(CharacterAssets.slice(3).map((asset: Decoded) => asset.CharacterId), ['char-ski', 'char-chs']);
    for (const field of ['Cards', 'Photos', 'Accessories', 'Costumes', 'Quests']) {
      assert.deepEqual(await listElements(users[0].id, field), []);
    }
    const ticket = 'item-daily_quest_ticket_01';
    const wrong = [{ ...fourth, CardId: fifth.CardId }, { ...fifth, CardId: fourth.CardId }];
    await call('SaveDeck', { ...first, Positions: wrong });
    const lessonArea = async () => (await listElements(users[0].id, 'Areas')).find(a => a.AreaId === 'area-exercise');
    assert.equal(await lessonArea(), undefined);
    const failed = await call('Start', first);
    const delta = failed.CommonResponse.UpdatedData;
    assert.deepEqual(delta.Areas, [{ AreaId: 'area-exercise' }]);
    assert.equal(delta.Quests[0].QuestId, lesson(1).QuestId);
    assert.equal(Number(delta.Quests[0].DailyClearCount ?? 0), 0);
    assert.ok(!delta.Quests[0].LastClearedTime && !delta.Quests[0].HighestScore);
    const area = await lessonArea();
    assert.ok(area && !area.ClearQuestCount && !area.LastClearedTime);
    await assert.rejects(call('SaveDeck', { ExerciseId: lesson(2).Id }), /lesson unavailable/);
    assert.ok(!failed.Result.Cleared);
    assert.deepEqual(failed.ClearRewards, []);
    assert.equal(await getItemAmount(users[0].id, ticket), 0);
    // An older pass must survive the first-clear grant in a separate batch.
    t.mock.method(Date, 'now', () => Date.parse('2026-12-24T13:00:00+09:00'));
    const earlier = Date.parse('2027-05-01T23:59:59.999+09:00');
    const later = Date.parse('2027-06-22T23:59:59.999+09:00');
    await putElements(users[0].id, 'Items', [{ ItemId: ticket, Amount: 1, ExpiredTime: earlier }]);
    await call('SaveDeck', { ...first, Positions: [fourth, fifth] });
    const clear = await call('Start', first);
    assert.ok(clear.Result.Cleared);
    assert.equal(clear.CommonResponse.UpdatedData.Areas, undefined);
    assert.ok(clear.CommonResponse.UpdatedData.Quests[0].LastClearedTime);
    assert.deepEqual(await lessonArea(), area);
    assert.ok(clear.Result.Charts.length > 0);
    assert.equal(clear.ClearRewards.length, 1);
    const reward = clear.ClearRewards[0];
    assert.ok(reward.IsNew);
    assert.deepEqual([reward.BeforeAmount, reward.AfterAmount, reward.AmountI64], [0, 3, 3]);
    const describe = (rows: Decoded[]) => rows.map(row => [row.ItemId, row.Amount, row.ExpiredTime]);
    assert.deepEqual(describe(clear.CommonResponse.UpdatedData.Items), [[ticket, 3, later]]);
    assert.deepEqual(describe(await listElements(users[0].id, 'Items')), [[ticket, 1, earlier], [ticket, 3, later]]);
    assert.equal(await getItemAmount(users[0].id, ticket), 4);
    const retry = await call('Start', first);
    assert.ok(retry.Result.Cleared);
    assert.deepEqual(retry.ClearRewards, []);
    assert.equal(await getItemAmount(users[0].id, ticket), 4);
    assert.equal(await getItemAmount(users[1].id, ticket), 0);
    await call('SaveDeck', first);
    assert.deepEqual(await positions(), []);
  } finally {
    await deleteTestPlayers(users.map(u => u.id), users.map(u => u.accountId));
  }
});
